const { app, BrowserWindow, ipcMain, Menu, dialog, shell, clipboard } = require('electron');
const path = require('path');
const { Store } = require('./store');
const { SessionManager, listShells } = require('./sessions');
const { parseArgs, parseSshUrl, fileCommand, isPlain } = require('./cli');
const integrate = require('./integrate');

if (process.env.AIO_USER_DATA) app.setPath('userData', process.env.AIO_USER_DATA);

// One running copy: a second launch hands its arguments to the first and exits.
// In development the app folder is itself an argument ("electron ."); drop it.
const ownArgs = process.argv.slice(1).filter((a) => app.isPackaged || path.resolve(a) !== app.getAppPath());
if (!app.requestSingleInstanceLock({ argv: ownArgs, cwd: process.cwd() })) app.exit(0);

let win = null;
let store = null;
let sessions = null;

// Launch requests: "open a tab in this folder / running this command / to this SSH host".
let nextLaunchId = 1;
let rendererReady = false;
const queued = [];
const commands = new Map(); // launch id -> command; the window only ever sees the id

function launch(req) {
  const id = nextLaunchId++;
  if (req.command) commands.set(id, req.command);
  const msg = { id, cwd: req.cwd, ssh: req.ssh, title: req.command ? path.basename(req.command[0]) : null, hasCommand: !!req.command };
  if (rendererReady && win && !win.isDestroyed()) {
    win.webContents.send('launch:open', msg);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  } else {
    queued.push(msg);
    if (app.isReady() && !win) createWindow();
  }
}

function launchPath(target) {
  let stat = null;
  try { stat = require('fs').statSync(target); } catch (_) { return; }
  if (stat.isDirectory()) launch({ cwd: target, command: null, ssh: null });
  else launch({ cwd: path.dirname(target), command: fileCommand(target), ssh: null });
}

app.on('second-instance', (_e, _argv, _cwd, data) => {
  const req = parseArgs((data && data.argv) || [], data && data.cwd);
  launch(req);
});
// macOS delivers opened files, folders and links as events, sometimes before the app is ready.
app.on('open-file', (e, file) => { e.preventDefault(); launchPath(file); });
app.on('open-url', (e, url) => { e.preventDefault(); const ssh = parseSshUrl(url); if (ssh) launch({ cwd: null, command: null, ssh }); });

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
  win.on('closed', () => { win = null; rendererReady = false; });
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
  ipcMain.handle('session:create', (_e, opts) => {
    if (opts.type === 'ssh') return sessions.createSsh(opts);
    const command = commands.get(opts.launchId) || null;
    commands.delete(opts.launchId);
    return sessions.createLocal({ ...opts, command });
  });
  ipcMain.handle('launch:drain', () => { rendererReady = true; return queued.splice(0); });
  ipcMain.handle('integrate:run', async (_e, action) => {
    try {
      if (action === 'default-terminal' && process.platform === 'linux') {
        const exec = process.env.APPIMAGE || (require('fs').existsSync('/usr/bin/axion') ? 'axion' : process.execPath);
        return await integrate.makeDefaultLinux({ home: app.getPath('home'), exec });
      }
      if (action === 'explorer-menu' && process.platform === 'win32') return await integrate.addExplorerMenuWindows({ exe: process.execPath });
      if (action === 'ssh-links') {
        return [app.setAsDefaultProtocolClient('ssh') ? 'Axion will now open ssh:// links.' : 'The system did not accept Axion as the app for ssh:// links.'];
      }
      return ['That option is not available on this system.'];
    } catch (err) { return [`Something went wrong: ${err.message}`]; }
  });
  ipcMain.on('session:write', (_e, id, data) => sessions.write(id, data));
  ipcMain.on('session:resize', (_e, id, cols, rows) => sessions.resize(id, cols, rows));
  ipcMain.on('session:kill', (_e, id) => sessions.kill(id));
  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(String(text)));
  ipcMain.handle('dialog:pickKey', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a private key', properties: ['openFile', 'showHiddenFiles'], defaultPath: path.join(app.getPath('home'), '.ssh') });
    return r.canceled ? null : r.filePaths[0];
  });

  const first = parseArgs(ownArgs, process.cwd());
  if (!isPlain(first) || !queued.length) launch(first);
  buildMenu();
  if (!win) createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (sessions) sessions.killAll();
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => { if (sessions) sessions.killAll(); });
