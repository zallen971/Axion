const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  loadStore: () => ipcRenderer.invoke('store:load'),
  saveStore: (key, value) => ipcRenderer.invoke('store:set', key, value),
  listShells: () => ipcRenderer.invoke('shells:list'),
  createSession: (opts) => ipcRenderer.invoke('session:create', opts),
  write: (id, data) => ipcRenderer.send('session:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('session:resize', id, cols, rows),
  kill: (id) => ipcRenderer.send('session:kill', id),
  onData: (fn) => ipcRenderer.on('session:data', (_e, id, data) => fn(id, data)),
  onExit: (fn) => ipcRenderer.on('session:exit', (_e, id, info) => fn(id, info)),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboard: (text) => ipcRenderer.send('clipboard:write', text),
  drainLaunches: () => ipcRenderer.invoke('launch:drain'),
  onLaunch: (fn) => ipcRenderer.on('launch:open', (_e, req) => fn(req)),
  integrate: (action) => ipcRenderer.invoke('integrate:run', action),
  pickKeyFile: () => ipcRenderer.invoke('dialog:pickKey'),
});
