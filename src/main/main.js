const { app, BrowserWindow, ipcMain, Menu, dialog, shell, clipboard } = require('electron');
const path = require('path');
const { Store } = require('./store');
const { SessionManager, listShells } = require('./sessions');

if (process.env.AIO_USER_DATA) app.setPath('userData', process.env.AIO_USER_DATA);

let win = null;
let store = null;
let sessions = null;

function confirmHostKey({ host, fingerprint, previous }) {
  if (process.env.AIO_TEST_TRUST_HOSTS === '1') return Promise.resolve(true);
  const changed = !!previous;
  return dialog.showMessageBox(win, {
    type: changed ? 'warning' : 'question',
    buttons: changed ? ['Cancel', 'Trust new key'] : ['Cancel', 'Trust and connect'],
    defaultId: changed ? 0 : 1,
    cancelId: 0,
    title: changed ? 'Host key has changed' : 'Unknown host',
    message: changed
      ? `The host key for ${host} has CHANGED since you last connected.`
      : `The authenticity of ${host} can't be established.`,
    detail: changed
      ? `This can mean the server was reinstalled, or that someone is intercepting the connection.\n\nPrevious: ${previous}\nNew: ${fingerprint}`
      : `Key fingerprint:\n${fingerprint}\n\nTrust this host and continue connecting?`,
  }).then((r) => r.response === 1);
}

function buildMenu() {
  // The default menu binds Ctrl+W / Ctrl+R, which shells need. Windows and Linux get no menu;
  // macOS keeps a minimal one so the standard app, edit and window commands work.
  if (process.platform !== 'darwin') return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: 'Edit', submenu: [{ role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { role: 'toggleDevTools' }] },
    { role: 'windowMenu' },
  ]));
}

function createWindow() {
  const settings = store.get('settings');
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 640, minHeight: 400,
    backgroundColor: settings.theme === 'light' ? '#eef0f4' : '#0f1115',
    title: 'Axion',
    icon: path.join(__dirname, '..', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  store = new Store(app.getPath('userData'));
  sessions = new SessionManager({
    store,
    confirmHostKey,
    send: (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); },
  });

  const EDITABLE = new Set(['hosts', 'snippets', 'settings']);
  ipcMain.handle('store:load', () => ({ hosts: store.get('hosts'), snippets: store.get('snippets'), settings: store.get('settings') }));
  ipcMain.handle('store:set', (_e, key, value) => { if (EDITABLE.has(key)) store.set(key, value); });
  ipcMain.handle('shells:list', () => listShells());
  ipcMain.handle('session:create', (_e, opts) => (opts.type === 'ssh' ? sessions.createSsh(opts) : sessions.createLocal(opts)));
  ipcMain.on('session:write', (_e, id, data) => sessions.write(id, data));
  ipcMain.on('session:resize', (_e, id, cols, rows) => sessions.resize(id, cols, rows));
  ipcMain.on('session:kill', (_e, id) => sessions.kill(id));
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('dialog:pickKey', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a private key', properties: ['openFile', 'showHiddenFiles'], defaultPath: path.join(app.getPath('home'), '.ssh') });
    return r.canceled ? null : r.filePaths[0];
  });

  buildMenu();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (sessions) sessions.killAll();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => { if (sessions) sessions.killAll(); });
