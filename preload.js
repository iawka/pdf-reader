// Folio Reader — preload bridge (runs sandboxed; exposes a small, explicit API)
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('folio', {
  platform: process.platform,
  ready: () => ipcRenderer.invoke('renderer-ready'),
  openDialog: () => ipcRenderer.invoke('open-dialog'),
  readFile: (filePath) => ipcRenderer.invoke('read-file', filePath),
  saveFile: (filePath, data) => ipcRenderer.invoke('save-file', filePath, data),
  saveAs: (suggestedPath, data) => ipcRenderer.invoke('save-as', suggestedPath, data),
  getRecent: () => ipcRenderer.invoke('get-recent'),
  removeRecent: (filePath) => ipcRenderer.invoke('remove-recent', filePath),
  reveal: (filePath) => ipcRenderer.invoke('reveal', filePath),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  setTitle: (title) => ipcRenderer.invoke('set-title', title),
  confirm: (opts) => ipcRenderer.invoke('confirm', opts),
  setFullScreen: (on) => ipcRenderer.invoke('set-fullscreen', on),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file) || null; } catch { return null; } },
  print: () => ipcRenderer.invoke('print'),
  log: (...parts) => ipcRenderer.invoke('log', ...parts),
  openLog: () => ipcRenderer.invoke('open-log'),
  quitAck: () => ipcRenderer.send('quit-ack'),
  confirmClose: () => ipcRenderer.invoke('confirm-close'),
  // Callbacks run in the page's world; never pass their return values back (see app.js).
  onMenu: (cb) => { ipcRenderer.on('menu', (_e, command) => { cb(command); }); },
  onOpenPath: (cb) => { ipcRenderer.on('open-path', (_e, filePath) => { cb(filePath); }); },
});
