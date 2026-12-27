'use strict';
const {contextBridge, ipcRenderer} = require('electron');
if (process.isMainFrame && location.protocol === 'http:' && location.hostname === '127.0.0.1') {
  const state = ipcRenderer.sendSync('reader-bootstrap');
  if (state) {
    for (const [name, value] of Object.entries(state)) contextBridge.exposeInMainWorld(name, value);
    contextBridge.exposeInMainWorld('pdfNoterLinux', {
      ready: () => ipcRenderer.invoke('reader-ready'),
      restart: () => ipcRenderer.invoke('reader-restart'),
      pick: (kind, name) => ipcRenderer.invoke('reader-pick', kind, name),
      fullscreen: enabled => ipcRenderer.invoke('reader-fullscreen', enabled),
      clipboardImages: () => ipcRenderer.invoke('reader-clipboard-images')
    });
  }
}
