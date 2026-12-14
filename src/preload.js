const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('api', {
  platform: process.platform,
  loadStore: invoke('store:load'),
  saveStore: invoke('store:set'),
  onStoreChanged: on('store:changed'),
  listShells: invoke('shells:list'),
  createSession: invoke('session:create'),
  sessionInfo: invoke('session:info'),
  write: (id, data) => ipcRenderer.send('session:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('session:resize', id, cols, rows),
  kill: (id) => ipcRenderer.send('session:kill', id),
  onData: on('session:data'),
  onExit: on('session:exit'),
  readClipboard: invoke('clipboard:read'),
  writeClipboard: (text) => ipcRenderer.send('clipboard:write', text),
  drainLaunches: invoke('launch:drain'),
  onLaunch: on('launch:open'),
  integrate: invoke('integrate:run'),
  hasSecret: invoke('secret:has'),
  forgetSecret: invoke('secret:forget'),
  importSshConfig: invoke('ssh:importConfig'),
  pickKeyFile: invoke('dialog:pickKey'),
  pickFolder: invoke('dialog:pickFolder'),
  sftpList: invoke('sftp:list'),
  sftpDownload: invoke('sftp:download'),
  sftpUpload: invoke('sftp:upload'),
  sftpMkdir: invoke('sftp:mkdir'),
  sftpRemove: invoke('sftp:remove'),
});
