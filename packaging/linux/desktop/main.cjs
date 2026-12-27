'use strict';
const {app, BrowserWindow, Menu, clipboard, dialog, ipcMain, session} = require('electron');
const {spawn} = require('node:child_process');
const {createHmac, randomBytes, randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {fileURLToPath} = require('node:url');

process.umask(0o077);
const root = path.resolve(__dirname, '..');
const install = process.env.PDF_NOTER_INSTALL_ROOT || root;
let restart = false;
let trialReady = process.env.PDF_NOTER_TRIAL_READY;
const restoreAfterUpdate = process.env.PDF_NOTER_RESTORE_AFTER_UPDATE === '1';
delete process.env.PDF_NOTER_TRIAL_READY;
delete process.env.PDF_NOTER_RESTORE_AFTER_UPDATE;
const data = path.join(process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local/share'), 'PDFNoter');
fs.mkdirSync(data, {recursive:true, mode:0o700});
app.setPath('userData', path.join(data, 'browser'));
app.enableSandbox();
const runtimePath = path.join(data, 'server-runtime.json'), tabsPath = path.join(data, 'last-window-tabs.json');
const secret = randomBytes(32).toString('hex'), instance = randomBytes(16).toString('hex');
const ticket = name => createHmac('sha256', secret).update(name).digest('hex');
let win, child, origin, approved = false, closing = false, quitting = false, startup;
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch (e) { if(e.code !== 'ENOENT') throw e; return null; }
}
function writeJson(file, value) {
  const tmp = file+'.'+instance+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(value),{mode:0o600});
  fs.renameSync(tmp,file);
}
function validTabs(tabs) {
  return tabs && Array.isArray(tabs.ids) && tabs.ids.every(x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x)) &&
    new Set(tabs.ids).size===tabs.ids.length && (tabs.activeId===null || tabs.ids.includes(tabs.activeId));
}
const pdfPaths = process.argv.slice(2).filter(x=>!x.startsWith('-') && /\.pdf$/i.test(x)).map(x=>path.resolve(x));
function topFrame(frame) {
  return win && frame && frame===win.webContents.mainFrame && [origin+'/',origin+'/index.html'].includes(frame.url);
}
async function post(route,body) {
  const response=await fetch(origin+'/api/'+route,{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json','X-Pdf-Noter':'1','X-Pdf-Noter-Access':ticket('shell-open:desktop-input')},
    body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  const result=await response.json();
  if(!response.ok) throw Error(result.error || 'Reader request failed');
  return result;
}
async function openFiles(paths) {
  if(!paths.length) return;
  await post('window/open-files',{token:ticket('shell-open:publish'),requestId:randomUUID().replaceAll('-',''),paths});
}
async function startService() {
  const log=fs.openSync(path.join(data,'server.log'),'a',0o600);
  try {
    child=spawn(path.join(root,'python/bin/python3'),['-E','-s','-B',path.join(root,'app/service.py'),data],{
      stdio:['pipe',log,log],env:{...process.env,PDF_NOTER_INSTALL_ROOT:install}});
  } finally {fs.closeSync(log);}
  let failed;
  child.on('error',e=>{failed=e;});
  child.stdin.on('error',e=>{failed=e;});
  child.stdin.end(JSON.stringify({secret,instance,pid:process.pid})+'\n');
  for(let n=0;n<300;n++) {
    if(failed || child.exitCode!==null || child.signalCode) throw failed || Error('Local service exited. '+path.join(data,'server.log'));
    const r=readJson(runtimePath);
    if(r?.pid===child.pid && r.ownerPID===process.pid && r.instanceId===instance && r.apiVersion===14 &&
       Number.isInteger(r.port) && r.port>0 && r.port<65536) {
      origin='http://127.0.0.1:'+r.port;
      const h=await (await fetch(origin+'/api/health',{redirect:'error',signal:AbortSignal.timeout(5000)})).json();
      if(h.instanceId!==instance || h.application!=='pdf-noter') throw Error('Reader instance mismatch');
      writeJson(runtimePath,{...r,aiClientToken:ticket('pdf-noter-ai:client')});
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  throw Error('Local service startup timed out. '+path.join(data,'server.log'));
}
function bindWindow() {
  Menu.setApplicationMenu(null);
  win=new BrowserWindow({width:1440,height:1000,show:false,webPreferences:{
    preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,
    webviewTag:false,devTools:false,backgroundThrottling:false}});
  const contents=win.webContents;
  contents.setWindowOpenHandler(()=>({action:'deny'}));
  contents.on('will-navigate',(event,url)=>{if(![origin+'/',origin+'/index.html'].includes(url)) event.preventDefault();});
  session.defaultSession.setPermissionCheckHandler((wc,p,url)=>wc===contents && url===origin &&
    ['clipboard-read','clipboard-sanitized-write'].includes(p));
  session.defaultSession.setPermissionRequestHandler((wc,p,callback,details)=>callback(wc===contents && topFrame(wc.mainFrame) &&
    details.isMainFrame && ['clipboard-read','clipboard-sanitized-write'].includes(p)));
  ipcMain.on('reader-bootstrap',e=>{
    e.returnValue=topFrame(e.senderFrame)?{__pdfNoterNativeExitReady:true,__pdfNoterPreviousTabs:readJson(tabsPath),
      __pdfNoterRestoreAfterUpdate:restoreAfterUpdate&&!pdfPaths.length,
      __pdfNoterOpenFilesToken:ticket('shell-open:receive'),__pdfNoterAiToken:ticket('pdf-noter-ai:window'),
      __pdfNoterWindowAccess:ticket('shell-open:desktop-input')}:null;
  });
  function handle(channel,fn) {
    ipcMain.handle(channel,(event,...args)=>{
      if(!topFrame(event.senderFrame)) throw Error('Reader window required');
      return fn(...args);
    });
  }
  handle('reader-ready',()=>{
    if(trialReady && path.dirname(trialReady)===path.dirname(root) &&
       /^boot-[a-f0-9]{32}$/.test(path.basename(trialReady))){
      fs.writeFileSync(trialReady,'ready',{flag:'wx',mode:0o600});
      trialReady=null;
    }
  });
  handle('reader-restart',async()=>{
    if(closing || quitting) return;
    if(!(await post('updates/restart',{})).ready) throw Error('Update not staged');
    restart=true;
    win.close();
  });
  handle('reader-fullscreen',enabled=>{
    if(typeof enabled==='boolean') win.setFullScreen(enabled);
    return {supported:true,enabled:typeof enabled==='boolean'?enabled:win.isFullScreen()};
  });
  handle('reader-pick',async(kind,name)=>{
    if(!['pdf','save-copy','save-pdf','backup','ocr-pack','bookx-folder'].includes(kind) || typeof name!=='string') throw Error('Invalid picker');
    const save=kind.startsWith('save-'), directory=kind==='bookx-folder';
    const filters=['backup','ocr-pack'].includes(kind)?[{name:'ZIP',extensions:['zip']}]:[{name:'PDF',extensions:['pdf']}];
    let defaultPath=name||undefined;
    if(save && !path.isAbsolute(name)){
      const home=app.getPath('home');
      const preferred=[path.join(install,'mydocuments'),path.join(home,'Documents','PDFNoter'),
        app.getPath('documents'),app.getPath('downloads'),home].find(p=>{
        try{fs.accessSync(p,fs.constants.W_OK|fs.constants.X_OK);return fs.statSync(p).isDirectory();}
        catch{return false;}
      });
      defaultPath=preferred?path.join(preferred,path.basename(name)):undefined;
    }
    const options={defaultPath,filters:directory?undefined:filters};
    const res=save?await dialog.showSaveDialog(win,options):await dialog.showOpenDialog(win,{...options,properties:[directory?'openDirectory':'openFile']});
    return {cancelled:res.canceled,path:res.canceled?null:(save?res.filePath:res.filePaths[0])};
  });
  handle('reader-clipboard-images',()=>{
    if(!win.isFocused()) throw Error('Focus the reader before pasting');
    const files=clipboard.readBuffer('text/uri-list').toString('utf8').split(/\r?\n/).filter(s=>s.startsWith('file:')).slice(0,2048);
    const paths=files.flatMap(s=>{try{return [fileURLToPath(s)];}catch{return [];}});
    return post('window/clipboard-images?preview=browser',{token:ticket('shell-open:receive'),paths});
  });
  win.on('close',async event=>{
    if(approved) return;
    event.preventDefault();
    if(closing) return;
    closing=true;
    try {
      const tabs=await contents.executeJavaScript('(async()=>{if(typeof window.__pdfNoterRequestClose!=="function")return undefined;return await window.__pdfNoterRequestClose() ? window.__pdfNoterExitTabs() : false;})()');
      if(tabs===false){restart=false;return;}
      if(tabs!==undefined){
        if(!validTabs(tabs)) throw Error('Invalid session snapshot');
        writeJson(tabsPath,tabs);
      }
      approved=true;win.destroy();
    } catch(error) {
      restart=false;
      await contents.executeJavaScript('window.__pdfNoterCloseFailed?.()').catch(()=>{});
      dialog.showErrorBox('PDF Noter',error.message);
    } finally {closing=false;}
  });
  win.once('ready-to-show',()=>win.show());
  return win.loadURL(origin+'/');
}
async function stop() {
  if(quitting) return;
  quitting=true;
  if(child && child.exitCode===null && !child.signalCode) {
    const exited=new Promise(resolve=>child.once('exit',resolve));
    if(origin) await post('shutdown',{token:secret}).catch(()=>{});
    if(!origin) child.kill();
    const timer=setTimeout(()=>child.kill(),3000);timer.unref();
    await exited;clearTimeout(timer);
  }
  if(readJson(runtimePath)?.instanceId===instance) fs.unlinkSync(runtimePath);
  if(approved && restart){
    app.releaseSingleInstanceLock();
    spawn(path.join(install,'PDFNoter'),[],{detached:true,stdio:'ignore',
      env:{...process.env,PDF_NOTER_RESTORE_AFTER_UPDATE:'1'}}).unref();
  }
  app.quit();
}
if(!app.requestSingleInstanceLock({pdfPaths})) app.quit();
else {
  app.on('second-instance',async(_e,_argv,_cwd,extra)=>{
    try {await startup;if(win.isMinimized())win.restore();win.show();win.focus();await openFiles(extra.pdfPaths);}
    catch(e){dialog.showErrorBox('PDF Noter',e.message);}
  });
  app.on('window-all-closed',()=>{void stop();});
  startup=app.whenReady().then(startService).then(bindWindow).then(()=>openFiles(pdfPaths));
  startup.catch(async e=>{if(!trialReady)dialog.showErrorBox('PDF Noter',e.message);approved=true;await stop();});
}
